mock_provider "aws" {
  mock_data "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/example"
    }
  }

  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      arn = "arn:aws:cloudfront::123456789012:distribution/EXAMPLE"
    }
  }

  mock_resource "aws_s3_bucket" {
    defaults = {
      arn = "arn:aws:s3:::kanjisurasura-site"
    }
  }

  mock_resource "aws_iam_openid_connect_provider" {
    defaults = {
      arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
    }
  }
}

override_resource {
  target = aws_s3_bucket.site
  values = {
    arn                         = "arn:aws:s3:::kanjisurasura-site"
    bucket_regional_domain_name = "kanjisurasura-site.s3.ap-northeast-1.amazonaws.com"
  }
}

override_resource {
  target = aws_s3_bucket.dev
  values = {
    arn                         = "arn:aws:s3:::kanjisurasura-site-dev"
    bucket_regional_domain_name = "kanjisurasura-site-dev.s3.ap-northeast-1.amazonaws.com"
  }
}

override_resource {
  target = aws_cloudfront_distribution.site
  values = {
    arn            = "arn:aws:cloudfront::123456789012:distribution/EXAMPLEPROD"
    id             = "EXAMPLEPROD"
    domain_name    = "prod-example.cloudfront.net"
    hosted_zone_id = "Z2FDTNDATAQYW2"
  }
}

override_resource {
  target = aws_cloudfront_distribution.dev
  values = {
    arn            = "arn:aws:cloudfront::123456789012:distribution/EXAMPLEDEV"
    id             = "EXAMPLEDEV"
    domain_name    = "dev-example.cloudfront.net"
    hosted_zone_id = "Z2FDTNDATAQYW2"
  }
}

override_resource {
  target = aws_acm_certificate.dev
  values = {
    arn = "arn:aws:acm:us-east-1:123456789012:certificate/dev-example"
    domain_validation_options = [{
      domain_name           = "dev.kanjisurasura.com"
      resource_record_name  = "_example.dev.kanjisurasura.com."
      resource_record_type  = "CNAME"
      resource_record_value = "_example.acm-validations.aws."
    }]
  }
}

run "only_prod_jobs_can_deploy_and_only_the_site" {
  assert {
    condition = (
      aws_iam_openid_connect_provider.github.url == "https://token.actions.githubusercontent.com" &&
      toset(aws_iam_openid_connect_provider.github.client_id_list) == toset(["sts.amazonaws.com"])
    )
    error_message = "The identity provider must be GitHub Actions with the AWS STS audience."
  }

  assert {
    condition = jsondecode(aws_iam_role.deploy_prod.assume_role_policy).Statement == [{
      Sid       = "AllowProdDeployJobs"
      Effect    = "Allow"
      Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:misaki-inoue@134610121/kanjisurasura@1484225328:environment:prod"
        }
      }
    }]
    error_message = "Only jobs in this repository's prod environment may assume the deploy role."
  }

  assert {
    condition = {
      for s in jsondecode(aws_iam_role_policy.deploy_prod.policy).Statement :
      s.Sid => { actions = sort(flatten([s.Action])), resource = s.Resource }
      } == {
      ListSiteBucket      = { actions = tolist(["s3:ListBucket"]), resource = aws_s3_bucket.site.arn }
      WriteSiteFiles      = { actions = tolist(["s3:DeleteObject", "s3:PutObject"]), resource = "${aws_s3_bucket.site.arn}/*" }
      InvalidateSiteCache = { actions = tolist(["cloudfront:CreateInvalidation"]), resource = aws_cloudfront_distribution.site.arn }
    }
    error_message = "The deploy role may only list, write and delete site files and invalidate the site distribution."
  }
}

run "only_dev_jobs_can_deploy_and_only_the_dev_site" {
  assert {
    condition = (
      aws_iam_role.deploy_dev.name == "kanjisurasura-deploy-dev" &&
      aws_iam_role_policy.deploy_dev.name == "deploy-site" &&
      aws_iam_role_policy.deploy_dev.role == aws_iam_role.deploy_dev.name
    )
    error_message = "The dev deploy policy must be attached to the dev deploy role."
  }

  assert {
    condition = jsondecode(aws_iam_role.deploy_dev.assume_role_policy) == {
      Version = "2012-10-17"
      Statement = [{
        Sid       = "AllowDevDeployJobs"
        Effect    = "Allow"
        Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
        Action    = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
            "token.actions.githubusercontent.com:sub" = "repo:misaki-inoue@134610121/kanjisurasura@1484225328:environment:dev"
          }
        }
      }]
    }
    error_message = "Only jobs in this repository's dev environment may assume the dev deploy role."
  }

  assert {
    condition = merge(jsondecode(aws_iam_role_policy.deploy_dev.policy), {
      Statement = [
        for s in jsondecode(aws_iam_role_policy.deploy_dev.policy).Statement :
        merge(s, { Action = sort(flatten([s.Action])) })
      ]
      }) == {
      Version = "2012-10-17"
      Statement = [
        {
          Sid      = "ListSiteBucket"
          Effect   = "Allow"
          Action   = tolist(["s3:ListBucket"])
          Resource = aws_s3_bucket.dev.arn
        },
        {
          Sid      = "WriteSiteFiles"
          Effect   = "Allow"
          Action   = tolist(["s3:DeleteObject", "s3:PutObject"])
          Resource = "${aws_s3_bucket.dev.arn}/*"
        },
        {
          Sid      = "InvalidateSiteCache"
          Effect   = "Allow"
          Action   = tolist(["cloudfront:CreateInvalidation"])
          Resource = aws_cloudfront_distribution.dev.arn
        },
      ]
    }
    error_message = "The dev deploy role may only list, write and delete dev site files and invalidate the dev distribution."
  }

  assert {
    condition = (
      aws_s3_bucket.dev.arn != aws_s3_bucket.site.arn &&
      aws_cloudfront_distribution.dev.arn != aws_cloudfront_distribution.site.arn
    )
    error_message = "Dev and prod must not share a bucket or distribution."
  }

  assert {
    condition     = output.dev_deploy_role_arn == aws_iam_role.deploy_dev.arn
    error_message = "The dev_deploy_role_arn output must be the dev deploy role."
  }
}
